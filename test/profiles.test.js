import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

process.env.EGO_LINUX_HOME = await mkdtemp(join(tmpdir(), "ego-linux-profiles-"));

const {
  createProfile,
  importChromeProfile,
  listProfiles,
  resolveProfile,
} = await import("../src/chromium.js");

test("profiles are created, listed and resolved by id or name", async () => {
  const profile = createProfile("Work");
  assert.equal(profile.id, "work");
  assert.equal(createProfile("Work"), null, "duplicate names are refused");

  const profiles = listProfiles();
  assert.ok(profiles.some((entry) => entry.id === "work"));
  assert.equal(profiles.filter((entry) => entry.isDefault).length, 1);
  assert.equal(resolveProfile("work").name, "Work");
  assert.equal(resolveProfile("Work").id, "work");
  assert.equal(resolveProfile().id, profiles[0].id);
  assert.throws(() => createProfile("."), /invalid profile name/);
  assert.throws(() => createProfile(".."), /invalid profile name/);
  assert.throws(
    () => resolveProfile("missing"),
    (error) => error.error_code === "EGO_PROFILE_NOT_FOUND",
  );

  await rm(process.env.EGO_LINUX_HOME, { recursive: true, force: true });
});

test("import-chrome copies the login-bearing profile files", async () => {
  const home = await mkdtemp(join(tmpdir(), "ego-linux-chrome-"));
  const source = join(home, "chrome");
  await mkdir(join(source, "Default", "Network"), { recursive: true });
  await mkdir(join(source, "Default", "Local Storage", "leveldb"), { recursive: true });
  await writeFile(join(source, "Local State"), "{}");
  await writeFile(join(source, "Default", "Cookies"), "cookies");
  await writeFile(join(source, "Default", "Network", "Cookies"), "network-cookies");
  await writeFile(join(source, "Default", "Preferences"), "{}");
  await writeFile(join(source, "Default", "Local Storage", "leveldb", "000003.log"), "ls");
  process.env.EGO_LINUX_HOME = home;
  process.env.EGO_LINUX_CHROME_DIR = source;

  createProfile("Work");
  const result = await importChromeProfile("work");
  assert.equal(result.source, source);
  assert.ok(result.copied.includes("Default/Network/Cookies"));
  const chromeDir = resolveProfile("work").chromeDir;
  for (const relative of [
    "Local State",
    "Default/Cookies",
    "Default/Network/Cookies",
    "Default/Preferences",
    join("Default", "Local Storage", "leveldb", "000003.log"),
  ]) {
    assert.ok(existsSync(join(chromeDir, relative)), relative);
  }

  delete process.env.EGO_LINUX_CHROME_DIR;
  await rm(home, { recursive: true, force: true });
});
