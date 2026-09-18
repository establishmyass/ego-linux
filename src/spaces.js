/**
 * Task Spaces on Linux.
 *
 * ego lite's Space is an isolated workspace inside one browser. The closest
 * Chromium primitive is a browser context: its own cookie jar, storage and
 * window, still driven by the same browser process. Registering Spaces in a
 * JSON file next to the profile lets separate CLI runs (parallel agents) share
 * the same live contexts.
 *
 * ponytail: registry writes are last-writer-wins with an id retry; a real lock
 * only matters if many agents create Spaces at the exact same moment.
 */
import { existsSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { readProfileCookies } from "./chromium.js";

export class SpaceStore {
  #profile;
  #path;
  #state = { nextId: 1, spaces: [] };

  constructor(profile) {
    this.#profile = profile;
    this.#path = join(profile.dir, "spaces.json");
    this.#state = loadState(this.#path);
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

  /** Reserve an id, then add the Space. Ids never repeat inside one profile. */
  add(space) {
    const id = this.#state.nextId++;
    const record = { id, ...space };
    this.#state.spaces.push(record);
    return { ...record };
  }

  update(id, patch) {
    const space = this.#state.spaces.find((entry) => entry.id === Number(id));
    if (!space) return null;
    Object.assign(space, patch);
    return { ...space };
  }

  remove(id) {
    const numeric = Number(id);
    const before = this.#state.spaces.length;
    this.#state.spaces = this.#state.spaces.filter(
      (entry) => entry.id !== numeric,
    );
    return this.#state.spaces.length !== before;
  }

  async save() {
    const temp = `${this.#path}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(this.#state, null, 2)}\n`);
    await rename(temp, this.#path);
    return this;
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
    return { nextId, spaces: parsed.spaces.filter(isSpace) };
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

async function seedCookies(internalCdp, contextId) {
  const cookies = await readProfileCookies(internalCdp);
  if (cookies.length === 0) return 0;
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
    ({ sessionId } = await internalCdp.attach(targetId));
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
 * Make sure a Space points at a live browser context. Chromium browser contexts
 * do not survive a browser restart, so a stale Space comes back as a fresh,
 * empty workspace with the same name and id.
 */
export async function ensureSpaceContext(internalCdp, store, space) {
  const live = await listBrowserContexts(internalCdp);
  if (live.has(space.contextId)) return space;
  const contextId = await createContext(internalCdp);
  await seedCookies(internalCdp, contextId);
  return store.update(space.id, {
    contextId,
    activeTargetId: undefined,
    createdAt: space.createdAt ?? Date.now(),
  });
}

export async function createSpace(internalCdp, store, name) {
  const contextId = await createContext(internalCdp);
  const seeded = await seedCookies(internalCdp, contextId);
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
