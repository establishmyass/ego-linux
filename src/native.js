/**
 * Linux implementation of the `globalThis.ego` native bindings.
 *
 * The macOS ego lite app injects this object into `ego-browser nodejs`. This
 * module reverse-engineers the same surface on top of a stock Chromium:
 *
 *   profiles   -> private --user-data-dir profiles
 *   task spaces-> isolated browser contexts (one window each)
 *   tabs       -> page targets inside the Space's context
 *   snapshot   -> Accessibility.getFullAXTree rendered into the native format
 *   CDP        -> one browser-level WebSocket the SDK sends raw messages on
 *
 * The SDK stream and the bridge's own CDP calls use separate connections, so
 * request ids and sessions can never collide.
 */
import {
  browserInstanceKey,
  createProfile,
  ensureBrowser,
  importChromeProfile,
  instanceKeyFromUrl,
  listProfiles,
  resolveProfile,
} from "./chromium.js";
import { statSync } from "node:fs";
import { join } from "node:path";

import { InternalCdp } from "./cdp.js";
import {
  buildSnapshot,
  collectAccessibility,
  collectViewportVisibility,
  filterableFrames,
  isFastProbe,
} from "./snapshot.js";
import { adoptSpaceLedger, HARNESS_INSTANCE_PREFIX, ledgerInstanceKey } from "./ledger.js";
import {
  applyPermissionPolicy,
  closeSpace,
  createSpace,
  ensureSpaceContext,
  listContextTargets,
  MAX_STORAGE_ENTRIES,
  MAX_STORAGE_VALUE,
  parsePermissionPolicy,
  primeTabStorage,
  readOriginStorage,
  SpaceStore,
  storageOrigin,
  syncCookies,
} from "./spaces.js";

export const VERSION = "0.12.1";

export const EGO_CODES = Object.freeze({
  BROWSER_UNAVAILABLE: "EGO_BROWSER_UNAVAILABLE",
  CDP_CHANNEL_UNAVAILABLE: "EGO_CDP_CHANNEL_UNAVAILABLE",
  CDP_SEND_FAILED: "EGO_CDP_SEND_FAILED",
  INVALID_ARGUMENT: "EGO_INVALID_ARGUMENT",
  OPERATION_FAILED: "EGO_OPERATION_FAILED",
  PROFILE_NOT_FOUND: "EGO_PROFILE_NOT_FOUND",
  SNAPSHOT_FAILED: "EGO_SNAPSHOT_FAILED",
  TASK_SPACE_NOT_FOUND: "EGO_TASK_SPACE_NOT_FOUND",
  TASK_SPACE_NOT_SELECTED: "EGO_TASK_SPACE_NOT_SELECTED",
  TASK_SPACE_USER_IN_CONTROL: "EGO_TASK_SPACE_USER_IN_CONTROL",
  WEB_CONTENTS_UNAVAILABLE: "EGO_WEB_CONTENTS_UNAVAILABLE",
});

/**
 * Raw CDP is routed through the selected Space. The SDK keeps the full protocol
 * for its own targets, but browser-level commands and target lifecycle events
 * are scoped so one Space can never read or drive another Space or the user's
 * profile context. EGO_LINUX_UNSAFE_CDP=1 disables the policy for debugging.
 */
const CDP_DENY = new Set([
  "Browser.close",
  "Browser.crash",
  "Browser.crashGpuProcess",
  "Target.createBrowserContext",
  "Target.disposeBrowserContext",
  "Target.getBrowserContexts",
  "Target.exposeDevToolsProtocol",
]);

const CDP_TARGET_SCOPED = new Set([
  "Target.activateTarget",
  "Target.attachToTarget",
  "Target.closeTarget",
  "Target.getTargetInfo",
]);

const CDP_STORAGE_SCOPED = new Set([
  "Storage.clearCookies",
  "Storage.clearDataForOrigin",
  "Storage.getCookies",
  "Storage.setCookies",
]);

const CDP_TARGET_EVENTS = new Set([
  "Target.targetCreated",
  "Target.targetCrashed",
  "Target.targetDestroyed",
  "Target.targetInfoChanged",
]);

const STORAGE_CAPTURE_INTERVAL_MS = 5000;

/** Page-side read that never ships more than the registry is allowed to keep. */
const STORAGE_READ_EXPRESSION = `(() => {
  try {
    const cap = ${MAX_STORAGE_VALUE};
    const max = ${MAX_STORAGE_ENTRIES};
    const take = (store) => {
      const out = [];
      for (let index = 0; index < store.length && out.length < max; index += 1) {
        const key = store.key(index);
        const value = store.getItem(key);
        if (typeof value === "string" && value.length <= cap) out.push([key, value]);
      }
      return out;
    };
    return { local: take(localStorage), session: take(sessionStorage) };
  } catch {
    return null;
  }
})()`;

function cookieJarMtime(profile) {
  for (const relative of ["Default/Network/Cookies", "Default/Cookies"]) {
    try {
      return statSync(join(profile.chromeDir, relative)).mtimeMs;
    } catch {
      // Try the next jar location.
    }
  }
  return 0;
}

function egoError(message, error_code) {
  return { error: message, error_code };
}

function typeError(message) {
  const error = new TypeError(message);
  error.error_code = EGO_CODES.INVALID_ARGUMENT;
  return error;
}

function controlError() {
  return egoError("manual_takeover", EGO_CODES.TASK_SPACE_USER_IN_CONTROL);
}

class ProfileRuntime {
  constructor(profile, publicConnection, internalConnection, options) {
    this.profile = profile;
    this.public = publicConnection;
    this.internal = internalConnection;
    this.url = options.url;
    this.internalCdp = new InternalCdp(internalConnection);
    this.store = new SpaceStore(profile);
    this.headless = options.headless;
  }
}

export class EgoLinuxBridge {
  #runtimes = new Map();
  #runtimePending = new Map();
  #defaultProfileId;
  #selectedId = null;
  #activeTargets = new Map();
  #targetContexts = new Map();
  #sessionTargets = new Map();
  #ego = null;
  #headless;
  #lazy = false;
  #unsafeCdp = false;
  #sdkPending = new Map();
  #syncStorage = false;
  #storageCache = new Map();
  #storageSources = new Map();
  #permissionPolicy = null;
  #instanceKey = null;
  #storageCapturedAt = new Map();

  constructor(options = {}) {
    this.#defaultProfileId = options.profileId;
    this.#headless = options.headless ?? process.env.EGO_LINUX_HEADLESS === "1";
    this.#lazy = options.lazy === true;
    this.#unsafeCdp = process.env.EGO_LINUX_UNSAFE_CDP === "1";
    this.#syncStorage =
      options.syncStorage ?? process.env.EGO_LINUX_SYNC_STORAGE === "1";
    this.#permissionPolicy = parsePermissionPolicy(
      options.permissions ?? process.env.EGO_LINUX_PERMISSIONS,
    );
    this.#instanceKey = options.instanceKey ?? null;
  }

  get ego() {
    return this.#ego;
  }

  async install(target = globalThis) {
    if (!this.#lazy) {
      const owners = new Map();
      for (const profile of listProfiles()) {
        for (const space of new SpaceStore(profile).list()) {
          const owner = owners.get(space.id);
          if (owner) {
            throw new Error(`Space id ${space.id} belongs to both ${owner} and ${profile.id}`);
          }
          owners.set(space.id, profile.id);
        }
      }
      const runtime = await this.#runtime(this.#defaultProfileId);
      for (const space of runtime.store.list()) {
        if (space.activeTargetId) {
          this.#activeTargets.set(space.id, space.activeTargetId);
        }
      }
      // Tab inventory recorded during a run must survive an exit that skips
      // dispose() (a hard stop, an uncaught throw in the SDK path).
      process.once("exit", () => this.flushSync());
    }
    const ego = {};
    this.#ego = ego;
    this.#define(ego);
    target.ego = ego;
    return ego;
  }

  /** Drop only the native connections; the browser stays alive on purpose. */
  dispose() {
    this.flushSync();
    for (const runtime of this.#runtimes.values()) {
      runtime.internalCdp.detachAll();
      runtime.public.close();
      runtime.internal.close();
    }
    this.#runtimes.clear();
  }

  /**
   * Browser-instance id for a profile: taken from the connection this process
   * is holding, never from a port file another process may be rewriting.
   */
  instanceKey(profileId) {
    const runtime = this.#runtimes.get(resolveProfile(profileId).id);
    return (
      instanceKeyFromUrl(runtime?.url) ?? browserInstanceKey(profileId)
    );
  }

  /** Synchronous registry flush, safe from `process.on("exit")`. */
  flushSync() {
    for (const runtime of this.#runtimes.values()) runtime.store.saveSync();
  }

  /** Every registered Space across profiles; used by the user-facing CLI. */
  async listSpaces() {
    const spaces = [];
    for (const profile of listProfiles()) {
      const store = new SpaceStore(profile);
      for (const space of store.list()) {
        spaces.push({
          id: space.id,
          name: space.name,
          profileId: profile.id,
          ownership: space.ownership || "agent",
          tabs: (space.tabs || []).map((tab) => tab.url),
        });
      }
    }
    spaces.sort((left, right) => left.id - right.id);
    return spaces;
  }

  /**
   * User-side control transfer (`ego-browser handoff` / `takeover`). Unlike the
   * script-side bindings this touches only the registry, so it works while an
   * agent process is running; the agent picks the change up on its next call.
   */
  async setSpaceOwnership(reference, ownership) {
    const matches = [];
    for (const profile of listProfiles()) {
      const store = new SpaceStore(profile);
      if (typeof reference === "number") {
        const space = store.byId(reference);
        if (space) matches.push({ store, space });
      } else {
        for (const space of store.list()) {
          if (space.name === reference) matches.push({ store, space });
        }
      }
    }
    if (matches.length === 0) {
      throw new Error(`task space not found: ${reference}`);
    }
    if (matches.length > 1) {
      throw new Error(
        `task space name is ambiguous: ${reference} (use the numeric id)`,
      );
    }
    const [{ store, space }] = matches;
    const updated = store.update(space.id, { ownership });
    await store.save();
    // An agent process may hold a live runtime with a cached registry; make it
    // observe the user's control change on its next call instead of waiting for
    // the reload TTL.
    this.#runtimes.get(store.profile.id)?.store.reloadIfStale(0);
    return {
      id: updated.id,
      name: updated.name,
      profileId: store.profile.id,
      ownership,
    };
  }

  /** Push the profile cookie jar into every Space (`ego-browser sync`). */
  async syncSpaces(profileId) {
    const results = [];
    const profiles = profileId ? [resolveProfile(profileId)] : listProfiles();
    for (const profile of profiles) {
      const store = new SpaceStore(profile);
      store.reloadIfStale(0);
      const spaces = store.list();
      if (spaces.length === 0) continue;
      const runtime = await this.#runtime(profile.id);
      for (const space of spaces) {
        const target = runtime.store.byId(space.id);
        if (!target) continue;
        const live = await this.#ensureContext(runtime, target);
        const added = await syncCookies(runtime.internalCdp, live.contextId);
        results.push({
          spaceId: live.id,
          name: live.name,
          profileId: profile.id,
          added,
        });
      }
      await runtime.store.save();
    }
    return results;
  }

  /** Record live tabs, cookies and page storage for reopening each Space. */
  async flushTabs(profileId) {
    const profiles = profileId ? [resolveProfile(profileId)] : listProfiles();
    const results = [];
    for (const profile of profiles) {
      const runtime = await this.#runtime(profile.id, { launch: false });
      if (!runtime) continue;
      for (const space of runtime.store.list()) {
        const targets = await listContextTargets(
          runtime.internalCdp,
          space.contextId,
        );
        if (targets.length === 0) continue;
        runtime.store.recordTabs(space.id, targets);
        await this.#captureState(runtime, space, targets, { force: true });
      }
      runtime.store.saveSync();
      results.push({ profileId: profile.id });
    }
    return results;
  }

  /**
   * Read one origin's localStorage from the profile's own context. This loads
   * the site in the profile (the only way CDP can address that origin's
   * storage), so it is opt-in, cached per process, and results are only ever
   * copied into the Space — never written back to the profile.
   */
  async #profileStorage(runtime, origin) {
    const key = `${runtime.profile.id}|${origin}`;
    const cached = this.#storageCache.get(key);
    if (cached && Date.now() - cached.at < 300_000) return cached.entries;
    let targetId = this.#storageSources.get(runtime.profile.id);
    if (!targetId) {
      ({ targetId } = await runtime.internalCdp.send("Target.createTarget", {
        url: "about:blank",
      }));
      this.#storageSources.set(runtime.profile.id, targetId);
    }
    const entries = await readOriginStorage(runtime.internalCdp, targetId, origin);
    this.#storageCache.set(key, { at: Date.now(), entries });
    return entries;
  }

  /**
   * Snapshot the Space's cookies and each tab's storage into its registry.
   * Reads are capped inside the page (entry count and value size) so a site
   * that stores megabytes cannot make every snapshot slow, and repeat captures
   * for the same tab are throttled; `flushTabs` forces them.
   */
  async #captureState(runtime, space, targets, { force = false } = {}) {
    const { cookies } = await runtime.internalCdp.send("Storage.getCookies", {
      browserContextId: space.contextId,
    });
    if (!Array.isArray(cookies)) throw new Error("could not capture Space cookies");
    if (JSON.stringify(space.cookies) !== JSON.stringify(cookies)) {
      runtime.store.update(space.id, { cookies });
    }
    for (const target of targets) {
      const origin = storageOrigin(target.url);
      if (!origin) continue;
      const key = `${space.id}:${target.targetId}`;
      const last = this.#storageCapturedAt.get(key) || 0;
      if (!force && Date.now() - last < STORAGE_CAPTURE_INTERVAL_MS) continue;
      this.#storageCapturedAt.set(key, Date.now());
      let sessionId;
      try {
        sessionId = await runtime.internalCdp.attach(target.targetId);
        const { result } = await runtime.internalCdp.send(
          "Runtime.evaluate",
          { expression: STORAGE_READ_EXPRESSION, returnByValue: true },
          sessionId,
        );
        const value = result?.value;
        if (Array.isArray(value?.local)) {
          runtime.store.recordStorage(space.id, origin, value.local);
        }
        if (Array.isArray(value?.session)) {
          runtime.store.recordSession(space.id, target.targetId, value.session);
        }
      } catch {
        // A tab that navigated mid-read, or one without storage access, is skipped.
      } finally {
        if (sessionId) await runtime.internalCdp.detach(sessionId);
      }
    }
  }

  async #runtime(profileId, options = {}) {
    const profile = resolveProfile(profileId);
    const existing = this.#runtimes.get(profile.id);
    if (existing && !existing.public.closed) return existing;
    const pending = this.#runtimePending.get(profile.id);
    if (pending) return pending;
    const opening = this.#openRuntime(profile, options);
    this.#runtimePending.set(profile.id, opening);
    try {
      return await opening;
    } finally {
      this.#runtimePending.delete(profile.id);
    }
  }

  async #openRuntime(profile, options) {
    const connections = await ensureBrowser(profile.id, {
      headless: this.#headless,
      launch: options.launch !== false,
    });
    if (!connections) return null;
    const { public: publicConnection, internal: internalConnection } = connections;
    const runtime = new ProfileRuntime(
      profile,
      publicConnection,
      internalConnection,
      { headless: this.#headless, url: connections.url },
    );
    this.#runtimes.set(profile.id, runtime);
    await this.#wire(runtime);
    return runtime;
  }

  async #wire(runtime) {
    const profileId = runtime.profile.id;
    const forward = (text) => {
      let message = null;
      try {
        message = JSON.parse(text);
      } catch {
        // Malformed frames are not part of the CDP contract.
      }
      const context = this.#unsafeCdp ? null : this.#selectedContextId();
      const foreignEvent = this.#isForeignTargetEvent(message, context);
      this.#track(profileId, message);
      let outgoing = text;
      if (message && Object.hasOwn(message, "id") && !this.#unsafeCdp) {
        outgoing = this.#rewriteSdkResponse(message, context);
        this.#sdkPending.delete(message.id);
      }
      if (foreignEvent) return;
      const callback = this.#ego?.onCDPMessage;
      if (typeof callback === "function") {
        try {
          callback(outgoing);
        } catch (error) {
          console.error("[ego-linux] onCDPMessage failed:", error);
        }
      }
    };
    runtime.public.onMessage(forward);
    runtime.internal.onMessage((text) => {
      let message = null;
      try {
        message = JSON.parse(text);
      } catch {
        return;
      }
      this.#track(profileId, message);
    });
    runtime.internalCdp
      .send("Target.setDiscoverTargets", { discover: true })
      .catch(() => {});
  }

  #track(profileId, message) {
    if (!message) return;
    const method = message.method;
    if (!method) return;
    const params = message.params || {};
    if (method === "Target.targetCreated" || method === "Target.targetInfoChanged") {
      const info = params.targetInfo;
      if (info?.targetId) {
        this.#targetContexts.set(info.targetId, info.browserContextId);
      }
      return;
    }
    if (method === "Target.targetDestroyed") {
      this.#targetContexts.delete(params.targetId);
      for (const [spaceId, activeId] of this.#activeTargets) {
        if (activeId === params.targetId) this.#activeTargets.delete(spaceId);
      }
      return;
    }
    if (method === "Target.attachedToTarget") {
      const info = params.targetInfo || {};
      if (params.sessionId && info.targetId) {
        this.#sessionTargets.set(params.sessionId, info.targetId);
      }
      if (info.targetId) {
        this.#targetContexts.set(info.targetId, info.browserContextId);
      }
      return;
    }
    if (method === "Target.detachedFromTarget" && params.sessionId) {
      this.#sessionTargets.delete(params.sessionId);
    }
  }

  #spaceForTarget(targetId) {
    const contextId = this.#targetContexts.get(targetId);
    if (!contextId) return null;
    for (const runtime of this.#runtimes.values()) {
      const space = runtime.store
        .list()
        .find((entry) => entry.contextId === contextId);
      if (space) return { runtime, space };
    }
    return null;
  }

  #define(ego) {
    ego.getBrowserVersion = async () => ({
      currentVersion: VERSION,
      updateAvailable: false,
    });
    ego.listProfiles = async () => ({
      profiles: listProfiles().map(({ id, name, isDefault }) => ({
        id,
        name,
        isDefault,
      })),
    });
    ego.useTaskSpace = (id) => {
      if (typeof id !== "number" || !Number.isInteger(id) || id < 0) {
        throw typeError("useTaskSpace requires a numeric task-space id");
      }
      this.#selectedId = id;
      return id;
    };
    ego.listTaskSpaces = async () => this.#listTaskSpaces();
    ego.createTaskSpace = (name, profileId) =>
      this.#createTaskSpace(name, profileId);
    ego.claimTaskSpace = (id, name) => this.#claimTaskSpace(id, name);
    ego.closeTaskSpace = () => this.#withSelected(({ runtime, space }) =>
      this.#closeTaskSpace(runtime, space),
    );
    ego.completeTaskSpace = () => this.#withSelected(({ runtime, space }) =>
      this.#completeTaskSpace(runtime, space),
    );
    ego.handOffTaskSpace = () =>
      this.#withSelected(({ runtime, space }) =>
        this.#setOwnership(runtime, space, "agentDelegatedToUser", "handed off to the user"),
      );
    ego.takeOverTaskSpace = () =>
      this.#withSelected(({ runtime, space }) =>
        this.#setOwnership(runtime, space, "agent", "taken over by the agent"),
      );
    ego.setAgentTaskState = (state) =>
      this.#withSelected(({ runtime, space }) => {
        if (typeof state !== "string") {
          throw typeError("setAgentTaskState requires a string");
        }
        if (space.ownership !== "agent") return controlError();
        return `${space.id} state updated.`;
      });
    ego.animationHighlightMouseToPosition = (x, y) =>
      this.#withSelected(({ space }) => {
        if (typeof x !== "number" || typeof y !== "number") {
          throw typeError(
            "animationHighlightMouseToPosition requires numeric coordinates",
          );
        }
        if (space.ownership !== "agent") return controlError();
        return `${space.id} mouse highlight shown.`;
      });
    ego.createTab = (url) => this.#createTab(url);
    ego.listTabs = () => this.#withSelected(({ runtime, space }) =>
      this.#listTabs(runtime, space),
    );
    ego.snapshot = (options) => this.#snapshot(options ?? {});
    ego.sendCDPMessage = (message) => this.#sendCDPMessage(message);
  }

  async #withSelected(operation) {
    const context = await this.#resolveSelected();
    if (context.error) return context;
    return operation(context);
  }

  async #resolveSelected() {
    if (this.#selectedId === null) {
      return {
        error: egoError("Task space not selected", EGO_CODES.TASK_SPACE_NOT_SELECTED),
      };
    }
    const selectedId = this.#selectedId;
    const matches = [];
    for (const profile of listProfiles()) {
      const runtime = this.#runtimes.get(profile.id);
      const store = runtime?.store || new SpaceStore(profile);
      store.reloadIfStale();
      if (store.byId(selectedId)) matches.push(profile);
    }
    if (matches.length > 1) {
      return {
        error: egoError(
          `Space id ${selectedId} is ambiguous across profiles`,
          EGO_CODES.OPERATION_FAILED,
        ),
      };
    }
    if (matches.length === 1) {
      const runtime = await this.#runtime(matches[0].id);
      runtime.store.reloadIfStale(0);
      const space = runtime.store.byId(selectedId);
      if (space) return { runtime, space };
    }
    return {
      error: egoError(
        `Task space not found: ${selectedId}`,
        EGO_CODES.TASK_SPACE_NOT_FOUND,
      ),
    };
  }

  async #listTaskSpaces() {
    const taskSpaces = [];
    for (const profile of listProfiles()) {
      const store = new SpaceStore(profile);
      store.reloadIfStale(0);
      for (const space of store.list()) {
        taskSpaces.push({
          taskId: space.name,
          id: space.id,
          name: space.name,
          createdBy: space.createdBy || "agent",
          ownership: space.ownership || "agent",
          profileId: profile.id,
          profileName: profile.name,
          recentTabTitles: [],
        });
      }
    }
    taskSpaces.sort((left, right) => left.id - right.id);
    const running = [...this.#runtimes.values()];
    for (const runtime of running) {
      const spaces = runtime.store.list();
      if (spaces.length === 0) continue;
      // One listing per profile: a `Target.getTargets` per Space made this
      // scale with the number of Spaces in every `taskSpace()` call.
      const titlesByContext = new Map();
      try {
        const { targetInfos = [] } = await runtime.internalCdp.send(
          "Target.getTargets",
        );
        for (const info of targetInfos) {
          if (info.type !== "page" || !info.browserContextId || !info.title) continue;
          const titles = titlesByContext.get(info.browserContextId) || [];
          titles.push(info.title);
          titlesByContext.set(info.browserContextId, titles);
        }
      } catch {
        // Titles are decoration; listing Spaces must not fail on a read error.
      }
      const titlesBySpace = new Map(
        spaces.map((space) => [space.id, titlesByContext.get(space.contextId)]),
      );
      for (const space of taskSpaces) {
        if (space.profileId !== runtime.profile.id) continue;
        const titles = titlesBySpace.get(space.id);
        if (titles?.length) space.recentTabTitles = titles;
      }
    }
    return { taskSpaces };
  }

  async #createTaskSpace(name, profileId) {
    if (typeof name !== "string" || name.length === 0) {
      throw typeError("createTaskSpace requires a non-empty name");
    }
    if (profileId !== undefined && typeof profileId !== "string") {
      throw typeError("createTaskSpace profileId must be a string");
    }
    let runtime;
    try {
      runtime = await this.#runtime(profileId === undefined ? undefined : profileId);
    } catch (error) {
      if (error?.error_code === EGO_CODES.PROFILE_NOT_FOUND) {
        return egoError("Profile not found", EGO_CODES.PROFILE_NOT_FOUND);
      }
      if (error instanceof TypeError) throw error;
      return egoError(
        error?.message || "No active browser",
        EGO_CODES.BROWSER_UNAVAILABLE,
      );
    }
    const space = await createSpace(
      runtime.internalCdp,
      runtime.store,
      name,
    );
    if (this.#permissionPolicy) {
      await applyPermissionPolicy(
        runtime.internalCdp,
        space.contextId,
        this.#permissionPolicy,
      ).catch(() => 0);
      runtime.store.update(space.id, { permissions: this.#permissionPolicy.raw });
      await runtime.store.save();
    }
    this.#selectedId = space.id;
    return { taskId: space.name, id: space.id, name: space.name };
  }

  async #claimTaskSpace(id, name) {
    if (typeof id !== "number" || !Number.isInteger(id)) {
      throw typeError("claimTaskSpace requires a numeric task-space id");
    }
    if (name !== undefined && typeof name !== "string") {
      throw typeError("claimTaskSpace name must be a string");
    }
    const profiles = listProfiles().filter((profile) =>
      new SpaceStore(profile).byId(id),
    );
    if (profiles.length > 1) {
      return egoError(`Space id ${id} is ambiguous across profiles`, EGO_CODES.OPERATION_FAILED);
    }
    for (const profile of profiles) {
      const store = new SpaceStore(profile);
      store.reloadIfStale(0);
      if (!store.byId(id)) continue;
      const runtime = await this.#runtime(profile.id);
      runtime.store.reloadIfStale(0);
      const found = runtime.store.byId(id);
      if (!found) break;
      const live = await this.#ensureContext(runtime, found);
      const updated = runtime.store.update(live.id, {
        ownership: "agent",
        ...(name ? { name } : {}),
      });
      await runtime.store.save();
      return { taskId: updated.name, id: updated.id, name: updated.name };
    }
    return egoError(
      `Task space not found: ${id}`,
      EGO_CODES.TASK_SPACE_NOT_FOUND,
    );
  }

  async #closeTaskSpace(runtime, space) {
    if (space.ownership !== "agent") return controlError();
    await closeSpace(runtime.internalCdp, runtime.store, space);
    this.#activeTargets.delete(space.id);
    if (this.#selectedId === space.id) this.#selectedId = null;
    return `${space.id} task space closed.`;
  }

  async #completeTaskSpace(runtime, space) {
    if (space.ownership !== "agent") return controlError();
    runtime.store.update(space.id, { ownership: "user" });
    await runtime.store.save();
    return `${space.id} task space completed.`;
  }

  async #setOwnership(runtime, space, ownership, verb) {
    const updated = runtime.store.update(space.id, { ownership });
    await runtime.store.save();
    return `${updated.id} has been ${verb}.`;
  }

  async #createTab(url) {
    if (typeof url !== "string") {
      throw typeError("createTab requires a url string");
    }
    const selected = await this.#resolveSelected();
    if (selected.error) return selected;
    const { runtime, space } = selected;
    if (space.ownership !== "agent") return controlError();
    const live = await this.#ensureContext(runtime, space);
    // A new tab is the natural moment to pull in logins the profile gained
    // after this Space was created — but only when the profile jar changed.
    const jarStamp = cookieJarMtime(runtime.profile);
    if (jarStamp === 0 || live.cookieSyncMtime !== jarStamp) {
      const added = await syncCookies(runtime.internalCdp, live.contextId);
      runtime.store.update(live.id, {
        cookieSyncMtime: jarStamp,
        seededCookies: added,
      });
    }
    // Opt-in: seed the origin's localStorage from the profile before the page
    // boots, using a bootstrap script instead of a second load.
    const origin = storageOrigin(url);
    let seeded = null;
    if (this.#syncStorage && origin && !runtime.store.storageFor(live.id, origin)) {
      const entries = await this.#profileStorage(runtime, origin).catch(() => []);
      if (entries.length > 0) {
        runtime.store.recordStorage(live.id, origin, entries);
        seeded = { origin, entries: runtime.store.storageFor(live.id, origin) };
      }
    }
    const { targetId } = await runtime.internalCdp.send("Target.createTarget", {
      url: seeded ? "about:blank" : url,
      browserContextId: live.contextId,
      background: false,
    });
    if (!targetId) {
      return egoError("createTab failed", EGO_CODES.OPERATION_FAILED);
    }
    if (seeded) {
      await primeTabStorage(
        runtime.internalCdp,
        targetId,
        url,
        seeded.origin,
        seeded.entries,
      ).catch(() => {});
    }
    this.#activeTargets.set(live.id, targetId);
    this.#targetContexts.set(targetId, live.contextId);
    runtime.store.update(live.id, { activeTargetId: targetId });
    runtime.store.recordTabs(
      live.id,
      await listContextTargets(runtime.internalCdp, live.contextId),
    );
    await runtime.store.save();
    return { targetId, url, title: "", active: true };
  }

  async #listTabs(runtime, space) {
    if (space.ownership !== "agent") return controlError();
    // A Space whose browser died comes back with its recorded tabs here.
    const live = await this.#ensureContext(runtime, space);
    const targets = await listContextTargets(runtime.internalCdp, live.contextId);
    runtime.store.recordTabs(live.id, targets);
    if (runtime.store.dirty) await runtime.store.save();
    const activeId = this.#activeTarget(live, targets);
    return {
      tabs: targets.map((target, index) => ({
        index,
        targetId: target.targetId,
        url: target.url,
        title: target.title || "",
        active: target.targetId === activeId,
      })),
    };
  }

  #activeTarget(space, targets) {
    const remembered = this.#activeTargets.get(space.id) || space.activeTargetId;
    if (remembered && targets.some((target) => target.targetId === remembered)) {
      return remembered;
    }
    return targets[0]?.targetId || null;
  }

  async #snapshot(options) {
    if (!options || typeof options !== "object" || Array.isArray(options)) {
      throw typeError("snapshot requires an options object");
    }
    const scope = options.scope ?? "full_page";
    if (!["full_page", "only_within_viewport", "subtree"].includes(scope)) {
      throw typeError("snapshot scope must be full_page, only_within_viewport, or subtree");
    }
    if (scope === "subtree") {
      if (!Number.isInteger(options.root) || options.root <= 0) {
        throw typeError("snapshot subtree requires a positive backend node id as root");
      }
    } else if (options.root !== undefined || options.frameId !== undefined) {
      throw typeError("snapshot root and frameId are only valid with subtree scope");
    }
    if (options.frameId !== undefined &&
        (typeof options.frameId !== "string" || !options.frameId)) {
      throw typeError("snapshot frameId requires a non-empty string");
    }
    const selected = await this.#resolveSelected();
    if (selected.error) {
      throw Object.assign(new Error(selected.error.error), {
        error_code: selected.error.error_code,
      });
    }
    const { runtime, space } = selected;
    if (space.ownership !== "agent") {
      throw Object.assign(new Error("manual_takeover"), {
        error_code: EGO_CODES.TASK_SPACE_USER_IN_CONTROL,
      });
    }
    if (isFastProbe(options.maxResultLength)) {
      return { content: "root\n", refs: [] };
    }
    // Revive a Space whose browser died before reading it, so a snapshot after
    // a restart sees the restored tabs instead of an empty workspace.
    const live = await this.#ensureContext(runtime, space);
    const targets = await listContextTargets(runtime.internalCdp, live.contextId);
    runtime.store.recordTabs(live.id, targets);
    const targetId = this.#activeTarget(live, targets);
    if (!targetId) {
      throw Object.assign(new Error("no web contents in this task space"), {
        error_code: EGO_CODES.WEB_CONTENTS_UNAVAILABLE,
      });
    }
    // Checkpoint cookies and active-page storage before returning a snapshot.
    await this.#captureState(
      runtime,
      live,
      targets.filter((target) => target.targetId === targetId),
    );
    if (runtime.store.dirty) await runtime.store.save();
    try {
      const collected = await collectAccessibility(runtime.internalCdp, targetId);
      try {
        const viewport = scope === "only_within_viewport";
        const result = buildSnapshot(
          collected,
          { scope, root: options.root, frameId: options.frameId },
          {
            ...options,
            filter: viewport,
            visibleBySession: viewport
              ? await collectViewportVisibility(runtime.internalCdp, collected)
              : new Map(),
            filterableFrames: viewport ? filterableFrames(collected) : new Set(),
          },
        );
        if (
          Number.isFinite(options.maxResultLength) &&
          options.maxResultLength > 0
        ) {
          result.content = result.content.slice(0, options.maxResultLength);
        }
        return result;
      } finally {
        for (const sessionId of collected.attached) {
          await runtime.internalCdp.detach(sessionId);
        }
      }
    } catch (error) {
      throw Object.assign(new Error(error?.message || "snapshot failed"), {
        error_code: error?.error_code === EGO_CODES.INVALID_ARGUMENT
          ? EGO_CODES.INVALID_ARGUMENT : EGO_CODES.SNAPSHOT_FAILED,
        cause: error,
      });
    }
  }

  #sendCDPMessage(message) {
    if (typeof message !== "string") {
      throw typeError("sendCDPMessage requires a JSON string");
    }
    let parsed = null;
    try {
      parsed = JSON.parse(message);
    } catch {
      throw typeError("sendCDPMessage requires a JSON-encoded message");
    }
    const sendError = (code) => {
      const callback = this.#ego?.onSendCDPMessageError;
      if (typeof callback === "function") {
        queueMicrotask(() => {
          try {
            callback(message, code);
          } catch (error) {
            console.error("[ego-linux] onSendCDPMessageError failed:", error);
          }
        });
      }
    };
    const selected = this.#selectedSpaceSync();
    if (!selected) {
      if (this.#selectedId === null) {
        sendError(EGO_CODES.TASK_SPACE_NOT_SELECTED);
      } else {
        // The SDK can send CDP immediately after useTaskSpace(), before an
        // async binding has opened that profile's browser connection.
        void this.#resolveSelected().then((resolved) => {
          if (resolved.error) sendError(resolved.error.error_code);
          else this.#forwardCdp(message, parsed, resolved, sendError);
        }).catch(() => sendError(EGO_CODES.CDP_CHANNEL_UNAVAILABLE));
      }
      return;
    }
    this.#forwardCdp(message, parsed, selected, sendError);
  }

  #forwardCdp(message, parsed, selected, sendError) {
    if (selected.space.ownership !== "agent") {
      sendError(EGO_CODES.TASK_SPACE_USER_IN_CONTROL);
      return;
    }
    if (selected.runtime.public.closed) {
      throw Object.assign(new Error("CDP channel is not connected"), {
        error_code: EGO_CODES.CDP_CHANNEL_UNAVAILABLE,
      });
    }
    let outgoing = message;
    if (!this.#unsafeCdp) {
      const context = selected.space.contextId;
      const decision = this.#cdpDecision(parsed, context);
      if (decision.deny) {
        this.#denyCdp(parsed.id, parsed.method, decision.deny);
        return;
      }
      if (decision.params) {
        parsed = { ...parsed, params: decision.params };
        outgoing = JSON.stringify(parsed);
      }
    }
    if (parsed.method === "Target.activateTarget" && parsed.params?.targetId) {
      const owner = this.#spaceForTarget(parsed.params.targetId);
      if (owner) {
        this.#activeTargets.set(owner.space.id, parsed.params.targetId);
        owner.runtime.store.update(owner.space.id, {
          activeTargetId: parsed.params.targetId,
        });
      }
    }
    this.#rememberSdkRequest(parsed);
    try {
      selected.runtime.public.forward(outgoing);
    } catch (error) {
      throw Object.assign(new Error(error?.message || "CDP send failed"), {
        error_code: EGO_CODES.CDP_SEND_FAILED,
      });
    }
  }

  /**
   * Revive a Space if needed and make sure its context carries the configured
   * permission policy. The policy is recorded so a running Space is only
   * touched when it actually changed.
   */
  async #ensureContext(runtime, space) {
    const live = await ensureSpaceContext(
      runtime.internalCdp,
      runtime.store,
      space,
    );
    let current = live;
    if (this.#permissionPolicy && live.permissions !== this.#permissionPolicy.raw) {
      await applyPermissionPolicy(
        runtime.internalCdp,
        live.contextId,
        this.#permissionPolicy,
      ).catch(() => 0);
      current = runtime.store.update(live.id, {
        permissions: this.#permissionPolicy.raw,
      });
    }
    // Point the harness page labels at this Space's tabs only when the browser
    // context was actually rebuilt (a restart): the harness's own ledger is
    // authoritative otherwise, and rewriting it would turn tabs the harness
    // considers unmanaged into consumed page labels.
    const revived = live.contextId !== space.contextId;
    const instanceKey = this.#instanceKey ?? this.instanceKey(this.#defaultProfileId);
    const ledgerKey = ledgerInstanceKey(current.id);
    const ledgerStale = ledgerKey !== null && ledgerKey !== `${HARNESS_INSTANCE_PREFIX}${instanceKey}`;
    if ((revived || ledgerStale) && current.tabs?.length > 0) {
      adoptSpaceLedger({
        spaceId: current.id,
        instanceKey,
        tabs: current.tabs,
      });
    }
    return current;
  }

  /** Context of the selected Space, or null when nothing is selected. */
  #selectedContextId() {
    if (this.#selectedId === null) return null;
    for (const runtime of this.#runtimes.values()) {
      const space = runtime.store.byId(this.#selectedId);
      if (space) return space.contextId;
    }
    return null;
  }

  /**
   * Decide what to do with one SDK message: deny cross-Space access, inject the
   * Space context where the protocol would otherwise default to the profile's,
   * and leave everything else untouched.
   */
  #cdpDecision(parsed, context) {
    const method = parsed.method;
    if (typeof method !== "string" || method.length === 0) {
      return { deny: "message has no method" };
    }
    if (CDP_DENY.has(method)) {
      return { deny: "not available inside a task space" };
    }
    const params = { ...(parsed.params || {}) };
    if (method === "Target.createTarget") {
      if (params.browserContextId && params.browserContextId !== context) {
        return { deny: "target context is outside this task space" };
      }
      params.browserContextId = context;
      return { params };
    }
    if (CDP_TARGET_SCOPED.has(method) && typeof params.targetId === "string") {
      const known = this.#targetContexts.get(params.targetId);
      if (known !== undefined && known !== context) {
        return { deny: "target is outside this task space" };
      }
    }
    if (CDP_STORAGE_SCOPED.has(method)) {
      if (params.browserContextId && params.browserContextId !== context) {
        return { deny: "storage context is outside this task space" };
      }
      params.browserContextId = context;
      return { params };
    }
    if (parsed.sessionId) {
      const targetId = this.#sessionTargets.get(parsed.sessionId);
      const known = targetId ? this.#targetContexts.get(targetId) : undefined;
      if (known !== undefined && known !== context) {
        return { deny: "session belongs to another task space" };
      }
    }
    return {};
  }

  #rememberSdkRequest(parsed) {
    if (parsed.id === undefined) return;
    this.#sdkPending.set(parsed.id, {
      method: parsed.method,
      params: parsed.params || {},
      at: Date.now(),
    });
    if (this.#sdkPending.size <= 500) return;
    for (const [id, entry] of this.#sdkPending) {
      if (Date.now() - entry.at > 60_000) this.#sdkPending.delete(id);
      if (this.#sdkPending.size <= 400) break;
    }
  }

  #rewriteSdkResponse(message, context) {
    const pending = this.#sdkPending.get(message.id);
    if (!pending) return JSON.stringify(message);
    if (
      pending.method === "Target.attachToTarget" &&
      message.result?.sessionId &&
      typeof pending.params.targetId === "string"
    ) {
      this.#sessionTargets.set(message.result.sessionId, pending.params.targetId);
    }
    if (
      pending.method === "Target.getTargets" &&
      context &&
      Array.isArray(message.result?.targetInfos)
    ) {
      message.result.targetInfos = message.result.targetInfos.filter(
        (info) => info.browserContextId === context,
      );
    }
    return JSON.stringify(message);
  }

  /** Target lifecycle events for other Spaces or the profile are not ours. */
  #isForeignTargetEvent(message, context) {
    if (!context || !message?.method) return false;
    if (!CDP_TARGET_EVENTS.has(message.method)) return false;
    const params = message.params || {};
    const targetId = params.targetId || params.targetInfo?.targetId;
    const targetContext =
      params.targetInfo?.browserContextId ??
      (targetId ? this.#targetContexts.get(targetId) : undefined);
    return targetContext !== undefined && targetContext !== context;
  }

  #denyCdp(id, method, reason) {
    if (id === undefined) return;
    const payload = JSON.stringify({
      id,
      error: { code: -32601, message: `${method}: ${reason}` },
    });
    queueMicrotask(() => {
      try {
        this.#ego?.onCDPMessage?.(payload);
      } catch (error) {
        console.error("[ego-linux] onCDPMessage failed:", error);
      }
    });
  }

  #selectedSpaceSync() {
    if (this.#selectedId === null) return null;
    for (const runtime of this.#runtimes.values()) {
      runtime.store.reloadIfStale(0);
      const space = runtime.store.byId(this.#selectedId);
      if (space) return { runtime, space };
    }
    return null;
  }
}

export async function installEgoLinuxBridge(options = {}) {
  const bridge = new EgoLinuxBridge(options);
  await bridge.install(options.target || globalThis);
  return bridge;
}

export { createProfile, importChromeProfile, listProfiles, resolveProfile };
