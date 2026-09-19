import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SpaceStore } from "../src/spaces.js";

async function withProfile(run) {
  const dir = await mkdtemp(join(tmpdir(), "ego-linux-store-"));
  try {
    await run({ id: "test", name: "Test", dir, chromeDir: join(dir, "chrome") });
  } finally {
    await rm(dir, { recursive: true, force: true });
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

test("concurrent creators keep each other's Spaces", async () => {
  await withProfile(async (profile) => {
    const a = new SpaceStore(profile);
    const b = new SpaceStore(profile); // both load the same (empty) file
    space(a, "from-a", 1);
    await a.save();
    space(b, "from-b", 2); // b never saw a's write
    await b.save();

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
