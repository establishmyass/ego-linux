import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SpaceStore } from "../src/spaces.js";

async function withProfile(run) {
  const home = await mkdtemp(join(tmpdir(), "ego-linux-store-"));
  const dir = join(home, "profiles", "test");
  await mkdir(dir, { recursive: true });
  try {
    await run({ id: "test", name: "Test", dir, chromeDir: join(dir, "chrome") });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

function space(store, name, id) {
  return store.add({
    name,
    contextId: `ctx-${id}`,
    ownership: "agent",
    createdBy: "agent",
    createdAt: Date.now(),
    tabs: [],
  });
}

function createInProcess(dir, name) {
  const resultPath = join(dir, `${name}.id`);
  const code = `
    import { writeFileSync } from "node:fs";
    import { SpaceStore } from ${JSON.stringify(new URL("../src/spaces.js", import.meta.url).href)};
    const store = new SpaceStore({ id: "test", dir: process.argv[1] });
    const record = store.add({ name: process.argv[2], contextId: process.argv[2] });
    await store.save();
    writeFileSync(process.argv[3], String(record.id));
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code, dir, name, resultPath]);
    let errors = "";
    child.stderr.on("data", (chunk) => (errors += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve(Number(readFileSync(resultPath, "utf8"))) : reject(new Error(errors)),
    );
  });
}

test("a removed Space is not resurrected by a later save", async () => {
  await withProfile(async (profile) => {
    const store = new SpaceStore(profile);
    const first = space(store, "first", 1);
    await store.save();
    store.remove(first.id);
    await store.save();
    store.update(first.id, { ownership: "user" }); // forces another write
    await store.save();

    const reloaded = new SpaceStore(profile);
    assert.deepEqual(reloaded.list(), []);
    assert.ok(!readFileSync(join(profile.dir, "spaces.json"), "utf8").includes("first"));
  });
});

test("registry checkpoints keep cookies private and replace older readable files", async () => {
  await withProfile(async profile => {
    const store = new SpaceStore(profile);
    const record = space(store, "login", 1);
    const path = join(profile.dir, "spaces.json");
    await writeFile(path, '{"spaces":[],"nextId":1}', { mode: 0o644 });
    store.update(record.id, { cookies: [{ name: "session", value: "login" }] });
    await store.save();
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(new SpaceStore(profile).byId(record.id).cookies[0].value, "login");
  });
});

test("concurrent creators keep each other's Spaces", async () => {
  await withProfile(async (profile) => {
    const a = new SpaceStore(profile);
    const b = new SpaceStore(profile); // both load the same (empty) file
    const first = space(a, "from-a", 1);
    const second = space(b, "from-b", 2);
    assert.notEqual(first.id, second.id, "ids are reserved before either save");
    await Promise.all([a.save(), b.save()]);

    const merged = new SpaceStore(profile).list();
    assert.deepEqual(
      merged.map((entry) => entry.name).sort(),
      ["from-a", "from-b"],
    );
    const next = new SpaceStore(profile);
    const created = space(next, "third", 3);
    assert.equal(created.id, 3, "ids continue past both writers");
  });
});

test("Space ids are unique across profiles", async () => {
  await withProfile(async (profile) => {
    const other = { ...profile, id: "other", dir: join(profile.dir, "..", "other") };
    await mkdir(other.dir);
    const first = new SpaceStore(profile);
    const second = new SpaceStore(other);
    const a = space(first, "from-first", 1);
    const b = space(second, "from-second", 2);
    assert.notEqual(a.id, b.id);
    await Promise.all([first.save(), second.save()]);
    assert.equal(new SpaceStore(profile).byId(a.id).name, "from-first");
    assert.equal(new SpaceStore(other).byId(b.id).name, "from-second");
  });
});

test("existing duplicate Space ids fail before a new id is reserved", async () => {
  await withProfile(async (profile) => {
    const other = { ...profile, id: "other", dir: join(profile.dir, "..", "other") };
    await mkdir(other.dir);
    const first = new SpaceStore(profile);
    const second = new SpaceStore(other);
    space(first, "old-first", 1);
    await first.save();
    // Simulate registries written by the old per-profile allocator.
    const legacy = JSON.parse(readFileSync(join(profile.dir, "spaces.json"), "utf8"));
    await writeFile(join(other.dir, "spaces.json"), JSON.stringify(legacy));
    assert.throws(() => space(second, "new", 2), /belongs to both/);
  });
});

test("separate processes keep every Space and reserve distinct ids", async () => {
  await withProfile(async (profile) => {
    const other = join(profile.dir, "..", "other");
    await mkdir(other);
    const ids = await Promise.all([
      createInProcess(profile.dir, "a"),
      createInProcess(other, "b"),
      createInProcess(profile.dir, "c"),
      createInProcess(other, "d"),
    ]);
    assert.equal(new Set(ids).size, 4, JSON.stringify(ids));
    const names = [
      ...new SpaceStore(profile).list(),
      ...new SpaceStore({ ...profile, dir: other }).list(),
    ].map((entry) => entry.name).sort();
    assert.deepEqual(names, ["a", "b", "c", "d"]);
  });
});

test("a stale tab save does not undo a handoff", async () => {
  await withProfile(async (profile) => {
    const agent = new SpaceStore(profile);
    const current = space(agent, "shared", 1);
    await agent.save();
    const user = new SpaceStore(profile);
    agent.recordTabs(current.id, [{ targetId: "tab", url: "about:blank" }]);
    user.update(current.id, { ownership: "user" });
    await user.save();
    await agent.save();
    assert.equal(new SpaceStore(profile).byId(current.id).ownership, "user");
  });
});

test("storage snapshots forget keys removed by the page", async () => {
  await withProfile(async (profile) => {
    const store = new SpaceStore(profile);
    const current = space(store, "storage", 1);
    store.recordTabs(current.id, [{ targetId: "tab", url: "https://example.com" }]);
    store.recordStorage(current.id, "https://example.com", [["token", "old"], ["keep", "yes"]]);
    store.recordSession(current.id, "tab", [["session", "old"], ["keep", "yes"]]);
    await store.save();

    store.recordStorage(current.id, "https://example.com", [["keep", "yes"]]);
    store.recordSession(current.id, "tab", [["keep", "yes"]]);
    assert.deepEqual(store.storageFor(current.id, "https://example.com"), { keep: "yes" });
    assert.deepEqual(store.byId(current.id).tabs[0].session, { keep: "yes" });
    assert.equal(store.recordStorage(current.id, "https://example.com", []), true);
    assert.equal(store.recordSession(current.id, "tab", []), true);
    await store.save();

    const restored = new SpaceStore(profile).byId(current.id);
    assert.equal(restored.storage?.["https://example.com"], undefined);
    assert.equal(restored.tabs[0].session, undefined);
  });
});
